/**
 * The billboard custom-shader hook implementation, shared by public billboard custom shaders
 * (`billboard-custom-shader.ts`) and the private particle shader (`particle-shader.ts`), which both register it.
 *
 * Only those opt-in modules import it, so the always-loaded billboard path never names `_customShader` /
 * `shaderParams`. It reads both off the opaque `system` and delegates to the descriptor's underscore-prefixed (mangled)
 * methods. It imports no custom-shader core, so particle bundles do not carry the public custom-shader feature.
 */
import type { BillboardCustomShader } from "./billboard-custom-shader.js";
import type { BillboardFxHook } from "./sprite-fx-hook.js";

const EMPTY_PARAMS: readonly number[] = [0, 0, 0, 0];

/** @internal */
export const BILLBOARD_CUSTOM_SHADER_HOOK: BillboardFxHook = {
    initSystem(system, opts) {
        const customShader = opts.customShader;
        if (customShader) {
            (system as { _customShader?: BillboardCustomShader })._customShader = customShader;
            system.shaderParams = [0, 0, 0, 0];
        }
    },
    pipelineKeyPart(system) {
        return system._customShader?._key ?? "";
    },
    shaderModule(engine, system) {
        return system._customShader?._getShaderModule(engine, system.orientation, system._depthMode) ?? null;
    },
    layoutEntries(system, startBinding) {
        return system._customShader?._layoutEntries(startBinding) ?? null;
    },
    createLayerFx(engine, label, system) {
        return system._customShader?._createLayerFx(engine, label) ?? null;
    },
    updateFx(fx, system, deltaMs) {
        fx.update(system.shaderParams ?? EMPTY_PARAMS, deltaMs);
    },
    bindEntries(fx, startBinding) {
        return fx.bindEntries(startBinding);
    },
    disposeFx(fx) {
        fx.destroy();
    },
};
